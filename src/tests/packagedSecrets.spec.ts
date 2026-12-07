import {
    mkdtempSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    rmSync,
    statSync,
    writeFileSync,
} from "fs"
import { tmpdir } from "os"
import { join, relative } from "path"

/**
 * The published package is `build/` minus `build/tests` (package.json
 * `files`). A private key sat in `src/demoswork/utils/createTestWorkScript.ts`
 * — outside `tests/` — so it compiled into the package and was handed to
 * every consumer. This walks the source that ships and fails on a key-shaped
 * or mnemonic-shaped literal.
 *
 * `documentation/` is not published, but a key, mnemonic, base58 secret, or
 * tokenized RPC URL committed there is still a credential. The same guard
 * walks that tree.
 */
const REPO_ROOT = join(__dirname, "..", "..")
const SRC_ROOT = join(REPO_ROOT, "src")
const DOC_ROOT = join(REPO_ROOT, "documentation")
const NOT_SHIPPED = new Set(["tests", "archive"])

/** A quoted 64-hex string: an EVM private key, a seed, or a raw hash. */
const HEX64_LITERAL = /["'`](?:0x)?([0-9a-fA-F]{64})["'`]/g
/** Twelve or more lowercase words in one quoted string. */
const MNEMONIC_LITERAL = /["'`]([a-z]+(?:\s+[a-z]+){11,23})["'`]/g

/**
 * This SDK signs for chains whose keys are not 64-hex, and a secret in one of
 * their formats would have sailed past the two patterns above. Base58 here is
 * the Bitcoin alphabet — no 0, O, I or l — which is also what XRP and Solana
 * encode with.
 */
const BASE58 = "[1-9A-HJ-NP-Za-km-z]"
/** An XRP family seed: `s` followed by 28 base58 characters. */
const XRP_SEED_LITERAL = new RegExp(`["'\`](s${BASE58}{28})["'\`]`, "g")
/** A Solana secret key: 64 bytes, base58, 86-88 characters. */
const SOLANA_SECRET_LITERAL = new RegExp(`["'\`](${BASE58}{86,88})["'\`]`, "g")
/** A Bitcoin WIF key: `5` uncompressed, `K` or `L` compressed. */
const BITCOIN_WIF_LITERAL = new RegExp(
    `["'\`]([5KL]${BASE58}{50,51})["'\`]`,
    "g",
)
/**
 * An RPC URL that carries a query token. The token is the credential; a
 * placeholder such as `<YOUR_RPC_URL>` has no query token and does not match.
 * Quoted strings and markdown links both count.
 */
const TOKENIZED_RPC_LITERAL =
    /(?:["'`(])(https?:\/\/[^\s"'`)]*[?&](?:token|apikey|api_key|api-key|access_token)=[^\s"'`&)#]{8,})/gi

/**
 * Shannon entropy per character.
 *
 * The base58 patterns match on shape alone, and plenty of ordinary
 * identifiers are the right shape — `storageProgramConfiguration` is 28
 * characters of base58 after an `s`. A key is encoded random bytes and an
 * identifier is not, so the two separate cleanly on entropy, and this keeps
 * the guard from crying wolf until someone stops believing it.
 */
function entropyPerChar(value: string): number {
    const counts = new Map<string, number>()
    for (const char of value) {
        counts.set(char, (counts.get(char) ?? 0) + 1)
    }
    let bits = 0
    for (const count of counts.values()) {
        const p = count / value.length
        bits -= p * Math.log2(p)
    }
    return bits
}

/** Random enough to be an encoded key rather than a name. */
export function looksLikeEncodedKey(value: string): boolean {
    return entropyPerChar(value) >= 4
}

/**
 * Constants that are hashes rather than credentials. A 64-hex literal that is
 * all zeroes is a placeholder address; anything else has to be justified here
 * by name so a new one cannot slip in unnoticed.
 */
const ALLOWED_HEX64 = new Set([
    "0".repeat(64),
    // The genesis transaction hash, the default argument of getTxByHash.
    "e25860ec6a7cccff0371091fed3a4c6839b1231ccec8cf2cb36eca3533af8f11",
    // Public SHA-256 pins of the identity ZK circuit artifacts
    // (src/encryption/zK/identity/artifacts.ts). Ceremony digests, not keys.
    "b55958f21696a3095e280cb222756c5fee6beea935aaf5d30c4c906de9d4ade3",
    "591c50c67cb669c09874b0a9cb544c678594b0fd4fee612539c86fb0a97bec56",
    "e02d5858493ffe323d2eb78c67ea02dd1d0f80662f68f702fa8cdda356af41fd",
    // Published ed25519 addresses in documentation/websdk.md. Public outputs.
    "263af3be8487729727d99b35dcfdc61bf920a9164249ad117b292e6d3c7194f8",
    "d354410dfe09779096f679ba68ecbf0e73f45af9b363192edff052667b63bcaa",
    "5004eb74216d55d439dda09f29c7611c59c426dad03d4b99e35a1b839cdff421",
    "90721022644444dd2d3b7bbc0df87fa8ef1838e2c83aa9ec40a64a41d48382d2",
    "6512ecf5d8ce1b07eb6886f302c2a2d58bc09f5c5c4905b50cde6a8796ce5bae",
])

const DOC_EXTENSIONS = new Set([
    ".md",
    ".mdx",
    ".markdown",
    ".ts",
    ".tsx",
    ".js",
    ".mjs",
    ".cjs",
    ".json",
    ".txt",
    ".yml",
    ".yaml",
])

function walk(
    dir: string,
    options: {
        skipDir?: (name: string) => boolean
        includeFile: (name: string) => boolean
    },
): string[] {
    const out: string[] = []
    for (const entry of readdirSync(dir)) {
        const path = join(dir, entry)
        if (statSync(path).isDirectory()) {
            if (options.skipDir?.(entry)) continue
            out.push(...walk(path, options))
            continue
        }
        if (options.includeFile(entry)) out.push(path)
    }
    return out
}

function shippedSourceFiles(dir: string): string[] {
    return walk(dir, {
        skipDir: name => NOT_SHIPPED.has(name),
        includeFile: name => name.endsWith(".ts"),
    })
}

function documentationFiles(root: string): string[] {
    return walk(root, {
        includeFile: name => {
            const dot = name.lastIndexOf(".")
            if (dot < 0) return false
            return DOC_EXTENSIONS.has(name.slice(dot).toLowerCase())
        },
    })
}

function findAll(text: string, pattern: RegExp): string[] {
    return [...text.matchAll(pattern)].map(match => match[1])
}

function hex64Offenders(files: string[], root: string): string[] {
    const offenders: string[] = []
    for (const path of files) {
        const found = findAll(readFileSync(path, "utf8"), HEX64_LITERAL).filter(
            value => !ALLOWED_HEX64.has(value.toLowerCase()),
        )
        if (found.length > 0) {
            offenders.push(`${relative(root, path)}: ${found.length}`)
        }
    }
    return offenders
}

function base58Offenders(files: string[], root: string): string[] {
    // XRP seeds, Solana secret keys and Bitcoin WIF keys are all base58,
    // so none of them would have shown up in a 64-hex search.
    const patterns: [string, RegExp][] = [
        ["XRP seed", XRP_SEED_LITERAL],
        ["Solana secret key", SOLANA_SECRET_LITERAL],
        ["Bitcoin WIF", BITCOIN_WIF_LITERAL],
    ]
    const offenders: string[] = []
    for (const path of files) {
        const text = readFileSync(path, "utf8")
        for (const [label, pattern] of patterns) {
            const found = findAll(text, pattern).filter(looksLikeEncodedKey)
            if (found.length > 0) {
                offenders.push(
                    `${relative(root, path)}: ${label} x${found.length}`,
                )
            }
        }
    }
    return offenders
}

function mnemonicOffenders(files: string[], root: string): string[] {
    const offenders: string[] = []
    for (const path of files) {
        if (findAll(readFileSync(path, "utf8"), MNEMONIC_LITERAL).length) {
            offenders.push(relative(root, path))
        }
    }
    return offenders
}

function tokenizedRpcOffenders(files: string[], root: string): string[] {
    const offenders: string[] = []
    for (const path of files) {
        const found = findAll(readFileSync(path, "utf8"), TOKENIZED_RPC_LITERAL)
        if (found.length > 0) {
            offenders.push(`${relative(root, path)}: ${found.length}`)
        }
    }
    return offenders
}

describe("the published package carries no credentials", () => {
    const files = shippedSourceFiles(SRC_ROOT)

    it("walks a meaningful amount of source", () => {
        expect(files.length).toBeGreaterThan(50)
    })

    it("has no key-shaped literals", () => {
        expect(hex64Offenders(files, SRC_ROOT)).toEqual([])
    })

    it("allowlists the public identity-circuit SHA-256 pins", () => {
        const artifacts = readFileSync(
            join(SRC_ROOT, "encryption/zK/identity/artifacts.ts"),
            "utf8",
        )
        const digests = findAll(artifacts, HEX64_LITERAL).map(value =>
            value.toLowerCase(),
        )

        expect(digests).toHaveLength(3)
        expect(digests.every(digest => ALLOWED_HEX64.has(digest))).toBe(true)
        expect(
            hex64Offenders(
                [join(SRC_ROOT, "encryption/zK/identity/artifacts.ts")],
                SRC_ROOT,
            ),
        ).toEqual([])
    })

    it("has no base58 key literals from the other chains this SDK signs for", () => {
        expect(base58Offenders(files, SRC_ROOT)).toEqual([])
    })

    it("has no mnemonic-shaped literals", () => {
        expect(mnemonicOffenders(files, SRC_ROOT)).toEqual([])
    })
})

describe("committed documentation carries no credentials", () => {
    const files = documentationFiles(DOC_ROOT)

    it("walks the documentation tree, including the multichain guides", () => {
        expect(files.length).toBeGreaterThan(5)
        expect(
            files.some(path => path.endsWith(join("multichain", "ten.md"))),
        ).toBe(true)
        expect(
            files.some(path => path.endsWith(join("multichain", "solana.md"))),
        ).toBe(true)
    })

    it("has no hex-64 key literals", () => {
        expect(hex64Offenders(files, REPO_ROOT)).toEqual([])
    })

    it("has no base58 key literals", () => {
        expect(base58Offenders(files, REPO_ROOT)).toEqual([])
    })

    it("has no mnemonic-shaped literals", () => {
        expect(mnemonicOffenders(files, REPO_ROOT)).toEqual([])
    })

    it("has no tokenized RPC URLs", () => {
        expect(tokenizedRpcOffenders(files, REPO_ROOT)).toEqual([])
    })
})

/**
 * A guard nobody has watched fail is not a guard. These are published test
 * vectors, and they live under `tests/`, which the package does not ship.
 */
describe("the guard catches what it claims to", () => {
    const planted: [string, RegExp, string][] = [
        [
            "XRP seed",
            XRP_SEED_LITERAL,
            `const seed = "snoPBrXtMeMyMHUVTgbuqAfg1SUTb"`,
        ],
        [
            "Bitcoin WIF",
            BITCOIN_WIF_LITERAL,
            `const wif = "5HueCGU8rMjxEXxiPuD5BDku4MkFqeZyd4dZ1jvhTVqvbTLvyTJ"`,
        ],
        [
            "Solana secret key",
            SOLANA_SECRET_LITERAL,
            `const key = "${"4wBqpZM9xaSheZzJSMawUHDgZ7miWfSsxmfVF5jJpYP".repeat(2)}"`,
        ],
    ]

    it.each(planted)("finds a planted %s", (_label, pattern, source) => {
        const found = findAll(source, pattern)

        expect(found).toHaveLength(1)
        // The base58 patterns match on shape, so the entropy filter has to
        // agree or a real key would be filtered back out.
        expect(looksLikeEncodedKey(found[0])).toBe(true)
    })

    it("finds a planted EVM private key", () => {
        // Hex carries at most 4 bits per character, so this one is matched on
        // shape alone and never passes through the entropy filter.
        const source = `const pk = "0x4c0883a69102937d6231471b5dbb6204fe512961708279a5b9d5b48a1a0f4b1c"`

        expect(findAll(source, HEX64_LITERAL)).toHaveLength(1)
    })

    it("does not fire on ordinary identifiers of the same shape", () => {
        const source = `
            const a = "storageProgramConfiguration"
            const b = "subscriptionManagerReference"
        `

        const flagged = findAll(source, XRP_SEED_LITERAL).filter(
            looksLikeEncodedKey,
        )

        expect(flagged).toEqual([])
    })

    it("ignores documentation placeholders", () => {
        const source = [
            'const rpc_url = "<YOUR_RPC_URL>"',
            "const privateKey = process.env.TEN_PRIVATE_KEY",
            "await instance.connectWallet(process.env.SOLANA_SECRET_KEY)",
        ].join("\n")

        expect(findAll(source, TOKENIZED_RPC_LITERAL)).toEqual([])
        expect(findAll(source, HEX64_LITERAL)).toEqual([])
        expect(findAll(source, SOLANA_SECRET_LITERAL)).toEqual([])
    })

    it("flags a synthetic secret planted under documentation/", () => {
        const root = mkdtempSync(join(tmpdir(), "demosdk-doc-secrets-"))
        const docs = join(root, "documentation")
        mkdirSync(docs)
        // 64 hex chars, built here so the committed source is not a key literal.
        // All zeroes is allowlisted; a trailing 1 is still key-shaped to the guard.
        const plantedHex = "0x" + "0".repeat(63) + "1"
        writeFileSync(
            join(docs, "fixture.md"),
            [
                // Joined at run time so the fixture scan over src/tests does not count it.
                'const rpc_url = "https://rpc.example.test/v1/?' + 'token=SYNTHETICRPCQUERYTOKEN00000001"',
                `const privateKey = "${plantedHex}"`,
            ].join("\n"),
        )

        try {
            const files = documentationFiles(docs)
            expect(tokenizedRpcOffenders(files, root)).toEqual([
                "documentation/fixture.md: 1",
            ])
            expect(hex64Offenders(files, root)).toEqual([
                "documentation/fixture.md: 1",
            ])
        } finally {
            rmSync(root, { recursive: true, force: true })
        }
    })
})
