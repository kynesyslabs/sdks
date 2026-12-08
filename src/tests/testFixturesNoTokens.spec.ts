import { readFileSync, readdirSync, statSync } from "fs"
import { join, relative } from "path"

/**
 * `src/tests/multichain/chainProviders.ts` used to carry TEN query tokens
 * and a dedicated Solana RPC host. This reads fixtures as text. A failure
 * names the file and a count, never the matched credential.
 */
const REPO_ROOT = join(__dirname, "..", "..")
const TESTS_ROOT = __dirname
const PROVIDERS = join(TESTS_ROOT, "multichain", "chainProviders.ts")

/** A query credential of 8 or more token characters sitting on an RPC URL. */
const QUERY_TOKEN =
    /https?:\/\/[^\s"'`]*[?&](?:token|apikey|api_key|api-key|access_token|key)=([A-Za-z0-9_-]{8,})/gi

/** A quoted 64-hex string: an EVM private key, a seed, or a raw secret. */
const HEX64 = /["'`](?:0x)?([0-9a-fA-F]{64})["'`]/g

/**
 * TEN query tokens were quoted 40-hex strings, separate from the URL they
 * were concatenated onto. 64-hex is counted on its own, above.
 */
const HEX_QUERY_TOKEN = /["'`]([0-9a-fA-F]{32,63})["'`]/g

/**
 * A Helius host other than the public cluster names. A dedicated host is
 * the credential.
 */
const DEDICATED_HELIUS =
    /https?:\/\/(?!(?:mainnet|devnet|testnet)\.helius-rpc\.com\b)[a-z0-9-]+\.helius-rpc\.com/gi

function count(text: string, pattern: RegExp): number {
    const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`
    return [...text.matchAll(new RegExp(pattern.source, flags))].length
}

function tokenizedRpcCount(text: string): number {
    return count(text, QUERY_TOKEN) + count(text, DEDICATED_HELIUS)
}

/** Counts only. The matched text stays out of the returned lines. */
function chainProviderSecretFindings(source: string): string[] {
    const findings: string[] = []
    const tokenized = tokenizedRpcCount(source)
    const hex64 = count(source, HEX64)
    const hexToken = count(source, HEX_QUERY_TOKEN)
    if (tokenized > 0) findings.push(`tokenized RPC URL x${tokenized}`)
    if (hex64 > 0) findings.push(`hex-64 secret x${hex64}`)
    if (hexToken > 0) findings.push(`hex query token x${hexToken}`)
    return findings
}

function walk(dir: string): string[] {
    const out: string[] = []
    for (const entry of readdirSync(dir)) {
        const path = join(dir, entry)
        if (statSync(path).isDirectory()) {
            out.push(...walk(path))
            continue
        }
        if (/\.(ts|js|json)$/.test(entry)) out.push(path)
    }
    return out
}

describe("test fixtures carry no RPC tokens", () => {
    const providers = readFileSync(PROVIDERS, "utf8")

    it("reads chainProviders.ts from disk", () => {
        expect(providers.length).toBeGreaterThan(200)
        expect(providers).toContain("TEN_TESTNET_RPC_TOKEN")
        expect(providers).toContain("TEN_TESTNET_ALT_RPC_TOKEN")
        expect(providers).toContain("process.env.SOLANA_MAINNET_RPC_URL")
    })

    it("keeps chainProviders.ts free of tokenized RPC URLs and hex secrets", () => {
        expect(chainProviderSecretFindings(providers)).toEqual([])
        expect(providers.includes("?token=")).toBe(false)
    })

    it("keeps every file under src/tests free of tokenized RPC URLs", () => {
        const offenders: string[] = []
        for (const path of walk(TESTS_ROOT)) {
            const found = tokenizedRpcCount(readFileSync(path, "utf8"))
            if (found > 0) {
                offenders.push(
                    `${relative(REPO_ROOT, path)}: tokenized RPC URL x${found}`,
                )
            }
        }

        expect(offenders).toEqual([])
    })

    it("reports a planted tokenized URL and hex secret as counts", () => {
        const queryToken = ["SYNTHETIC", "RPCQUERYTOKEN00000001"].join("")
        const hex64 = "ab".repeat(32)
        const hex40 = "cd".repeat(20)
        const dedicated = [
            "https://example-aaaa-fast-mainnet",
            "helius-rpc",
            "com",
        ].join(".")
        const source = [
            `const url = "https://rpc.example.test/v1/?token=${queryToken}"`,
            `const pk = "${hex64}"`,
            `const tenToken = "${hex40}"`,
            `const rpc = "${dedicated}"`,
        ].join("\n")

        const findings = chainProviderSecretFindings(source)
        const rendered = findings.join(" ")

        expect(findings).toEqual([
            "tokenized RPC URL x2",
            "hex-64 secret x1",
            "hex query token x1",
        ])
        expect(rendered.includes(queryToken)).toBe(false)
        expect(rendered.includes(hex64)).toBe(false)
        expect(rendered.includes(hex40)).toBe(false)
        expect(rendered.includes("example-aaaa")).toBe(false)
    })

    it("leaves public RPC URLs and placeholders alone", () => {
        const source = [
            'mainnet: "https://ethereum.publicnode.com"',
            'filecoin: "https://rpc.ankr.com/filecoin"',
            'fast: "https://mainnet.helius-rpc.com"',
            "const rpc_url = \"<YOUR_RPC_URL>\"",
            "const token = process.env.TEN_TESTNET_RPC_TOKEN",
            "url.searchParams.set(\"token\", token)",
        ].join("\n")

        expect(chainProviderSecretFindings(source)).toEqual([])
    })
})
