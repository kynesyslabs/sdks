import { execFileSync } from "child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { generateSecret } from "@/encryption/zK/identity/CommitmentService"
import { ZKIdentity } from "@/encryption/zK/identity/ZKIdentity"

const COMMITMENT_SERVICE = join(
    __dirname,
    "..",
    "..",
    "encryption",
    "zK",
    "identity",
    "CommitmentService.ts",
)

/**
 * Pull one function, including its `export` keyword, out of the TypeScript
 * source. The published package is ESM, where `require` is not defined, so
 * the function has to run under Node's own ESM loader.
 */
function extractFunction(source: string, signature: string): string {
    const start = source.indexOf(signature)
    if (start < 0) {
        throw new Error(`missing ${signature}`)
    }
    let depth = 0
    for (let index = source.indexOf("{", start); index < source.length; index++) {
        const character = source[index]
        if (character === "{") depth++
        else if (character === "}") {
            depth--
            if (depth === 0) return source.slice(start, index + 1)
        }
    }
    throw new Error(`unterminated ${signature}`)
}

describe("generateSecret", () => {
    it("returns 32 bytes from globalThis.crypto", () => {
        const spy = jest.spyOn(globalThis.crypto, "getRandomValues").mockImplementation(array => {
            const bytes = array as Uint8Array
            bytes.fill(0xab)
            return array
        })
        try {
            expect(generateSecret()).toBe("ab".repeat(32))
            expect(spy).toHaveBeenCalledTimes(1)
        } finally {
            spy.mockRestore()
        }
    })

    it("throws when Web Crypto is unavailable", () => {
        const original = globalThis.crypto
        Object.defineProperty(globalThis, "crypto", { value: undefined, configurable: true })
        try {
            expect(() => generateSecret()).toThrow(/secure random number generator/)
            expect(() => new ZKIdentity("github:12345")).toThrow(/secure random number generator/)
        } finally {
            Object.defineProperty(globalThis, "crypto", { value: original, configurable: true })
        }
    })

    it("lets ZKIdentity generate a secret without a CommonJS require", () => {
        const identity = new ZKIdentity("github:12345")
        expect(identity.getSecret()).toMatch(/^[0-9a-f]{64}$/)
        expect(identity.getSecret()).not.toBe(new ZKIdentity("github:12345").getSecret())
    })

    it("runs under Node ESM, where require is absent", () => {
        const source = readFileSync(COMMITMENT_SERVICE, "utf8")
        const script = [
            extractFunction(source, "function uint8ArrayToHex"),
            extractFunction(source, "export function generateSecret"),
            "const first = generateSecret()",
            "const second = generateSecret()",
            "if (first === second) throw new Error('generateSecret collided')",
            "if (!/^[0-9a-f]{64}$/.test(first)) throw new Error('generateSecret returned ' + first)",
        ].join("\n")

        const directory = mkdtempSync(join(tmpdir(), "generate-secret-"))
        const file = join(directory, "generateSecret.mts")
        try {
            writeFileSync(file, script)
            expect(() => execFileSync(process.execPath, [file], { encoding: "utf8" })).not.toThrow()
        } finally {
            rmSync(directory, { recursive: true, force: true })
        }
    })
})
