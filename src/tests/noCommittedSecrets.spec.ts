import { execFileSync } from "child_process"
import { readFileSync } from "fs"
import { wordlist } from "@scure/bip39/wordlists/english.js"

/**
 * Test wallets used to be committed in the specs, and a committed secret is
 * public for good. Networked specs now read their wallets
 * from the environment (utils/testSecrets.ts); offline specs use public test
 * vectors. This spec fails when a secret-looking literal comes back in the
 * tests, docs, examples or scripts.
 *
 * Add a value to PUBLIC_VECTORS only when it is a published test vector.
 */
const PUBLIC_VECTORS = new Set([
    // BIP-39 reference vectors (trezor/python-mnemonic vectors.json)
    "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
    "legal winner thank year wave sausage worth useful legal winner thank yellow",
    "letter advice cage absurd amount doctor acoustic avoid letter advice cage above",
    "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong",
    // Hardhat / Foundry default development mnemonic
    "test test test test test test test test test test test junk",
])

// Published example keys that packagedSecrets.spec.ts plants on purpose.
const PUBLIC_KEYS = new Set([
    "snoPBrXtMeMyMHUVTgbuqAfg1SUTb", // XRPL genesis seed ("masterpassphrase")
    "5HueCGU8rMjxEXxiPuD5BDku4MkFqeZyd4dZ1jvhTVqvbTLvyTJ", // Bitcoin wiki WIF example
])

const WORDS = new Set(wordlist)
const PHRASE = /["'`]((?:[a-z]+ ){11,23}[a-z]+)["'`]/g
const BASE58 = "[1-9A-HJ-NP-Za-km-z]"
const PATTERNS: { kind: string; re: RegExp }[] = [
    // Bitcoin WIF private keys (mainnet 5/K/L, testnet 9/c)
    { kind: "WIF key", re: new RegExp(`["'\`][5KLc9]${BASE58}{50,51}["'\`]`, "g") },
    // XRPL family seeds
    { kind: "XRPL seed", re: new RegExp(`["'\`]s${BASE58}{28,30}["'\`]`, "g") },
    // 64-byte secret keys in base58 (Solana); transaction signatures look the
    // same, so only literals handed to a key name count
    {
        kind: "base58 secret key",
        re: new RegExp(`(?:secret_?key|private_?key|keypair)\\s*[:=(]?\\s*["'\`]${BASE58}{86,88}["'\`]`, "gi"),
    },
    // NEAR-style prefixed keys
    { kind: "prefixed key", re: new RegExp(`["'\`](?:ed25519|secp256k1):${BASE58}{40,}["'\`]`, "g") },
    // Raw key bytes written as a number list and handed to a key constructor
    {
        kind: "byte-array key",
        re: /(?:fromSecretKey|fromSeed|secret_?key|private_?key)\s*[:=(]\s*(?:\w+\.from\(|new \w+\()?\s*\[\s*(?:\d{1,3}\s*,\s*){31,}/gi,
    },
    // Hex keys handed to a private-key name or a wallet/login call
    {
        kind: "hex private key",
        re: /(?:private_?key|secret|PRIVATE_KEY|login\(|connectWallet\()\s*[:=(]?\s*["'`](?:0x)?[0-9a-fA-F]{64}(?:[0-9a-fA-F]{64})?["'`]/gi,
    },
]

function testFiles(): string[] {
    return execFileSync("git", ["ls-files", "src/tests", "packages/*/test", "documentation", "examples", "scripts"], {
        encoding: "utf8",
    })
        .split("\n")
        .filter(file => /\.(ts|js|mjs|cjs|json|md)$/.test(file))
        .filter(file => !file.endsWith("noCommittedSecrets.spec.ts"))
}

function isRepeatedByte(hex: string): boolean {
    const body = hex.replace(/^0x/, "")
    return /^([0-9a-f]{2})\1+$/i.test(body)
}

describe("no committed wallet secrets", () => {
    const files = testFiles()

    it("scans the test tree", () => {
        expect(files.length).toBeGreaterThan(50)
    })

    it("has no private recovery phrases", () => {
        const found: string[] = []
        for (const file of files) {
            const text = readFileSync(file, "utf8")
            for (const match of text.matchAll(PHRASE)) {
                const words = match[1].split(" ")
                if (!words.every(word => WORDS.has(word))) continue
                if (PUBLIC_VECTORS.has(match[1])) continue
                found.push(`${file}: ${words.length}-word phrase`)
            }
        }
        expect(found).toEqual([])
    })

    it("has no private keys or seeds", () => {
        const found: string[] = []
        for (const file of files) {
            const text = readFileSync(file, "utf8")
            for (const { kind, re } of PATTERNS) {
                for (const match of text.matchAll(re)) {
                    const literal = match[0].match(/["'`]([^"'`]+)["'`]/)?.[1] ?? ""
                    if (PUBLIC_KEYS.has(literal)) continue
                    const hex = match[0].match(/(?:0x)?[0-9a-fA-F]{64,}/)
                    if (hex && isRepeatedByte(hex[0])) continue
                    found.push(`${file}: ${kind}`)
                }
            }
        }
        expect(found).toEqual([])
    })
})
