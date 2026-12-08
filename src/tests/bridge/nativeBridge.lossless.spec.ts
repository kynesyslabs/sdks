import { afterEach, describe, expect, it, jest } from "@jest/globals"
import forge from "node-forge"

import { methods } from "@/bridge/nativeBridge"
import { Cryptography, Hashing } from "@/encryption"
import { hexToUint8Array, uint8ArrayToHex } from "@/encryption/unifiedCrypto"

const PUBLIC_KEY = "0x" + "11".repeat(32)
const RECIPIENT = "0x" + "22".repeat(20)
const TANK = "0x" + "ab".repeat(20)
const DUMMY_KEY = "0x" + "33".repeat(64)

afterEach(() => {
    jest.restoreAllMocks()
})

function operation(privateKey: string) {
    return methods.generateOperation(
        privateKey,
        PUBLIC_KEY,
        "EVM",
        "eth",
        "EVM",
        "polygon",
        "0x" + "44".repeat(20),
        "0x" + "55".repeat(20),
        "1",
        "USDC",
    )
}

/** 64 bytes that are not UTF-8. A lone 0x80 is an illegal continuation. */
function highByteSignature(): Uint8Array {
    const raw = new Uint8Array(64)
    raw.fill(0x80)
    raw[1] = 0xff
    raw[2] = 0xfe
    raw[3] = 0xc0
    return raw
}

describe("generateOperation signature encoding", () => {
    it("round-trips signature bytes that are not UTF-8", () => {
        const raw = highByteSignature()
        expect(Array.from(raw).some(byte => byte >= 0x80)).toBe(true)
        expect(() => new TextDecoder("utf-8", { fatal: true }).decode(raw)).toThrow()
        expect(new TextDecoder().decode(raw)).toContain("\uFFFD")

        jest.spyOn(Cryptography, "sign").mockReturnValue(raw as never)
        const encoded = operation(DUMMY_KEY).params[1] as string

        expect(encoded).toBe(uint8ArrayToHex(raw))
        expect(encoded.slice(2)).toBe(Buffer.from(raw).toString("hex"))
        expect(hexToUint8Array(encoded)).toEqual(raw)
        expect(encoded).not.toBe(new TextDecoder().decode(raw))
    })

    it("round-trips a real ed25519 signature, including bytes >= 0x80", () => {
        const keypair = forge.pki.ed25519.generateKeyPair()
        const sign = jest.spyOn(Cryptography, "sign")
        const rpc = operation(keypair.privateKey as unknown as string)
        const raw = new Uint8Array(sign.mock.results[0].value as Uint8Array)
        const encoded = rpc.params[1] as string

        expect(raw).toHaveLength(64)
        expect(Array.from(raw).some(byte => byte >= 0x80)).toBe(true)
        expect(encoded).toBe(uint8ArrayToHex(raw))
        expect(hexToUint8Array(encoded)).toEqual(raw)
        expect(
            Cryptography.verify(
                sign.mock.calls[0][0] as string,
                raw,
                keypair.publicKey,
            ),
        ).toBe(true)
    })
})

describe("generateAtomicDepositAndBridge chain id and contract", () => {
    function call(
        chainId?: number,
        contractAddress?: string,
        privateKey: string = DUMMY_KEY,
    ) {
        return methods.generateAtomicDepositAndBridge(
            privateKey,
            PUBLIC_KEY,
            1,
            "usdc",
            "1000",
            "polygon",
            RECIPIENT,
            0,
            chainId,
            contractAddress,
        )
    }

    it("rejects a missing chainId instead of signing Sepolia", () => {
        const sign = jest.spyOn(Cryptography, "sign")
        expect(() =>
            methods.generateAtomicDepositAndBridge(
                DUMMY_KEY,
                PUBLIC_KEY,
                1,
                "usdc",
                "1000",
                "polygon",
                RECIPIENT,
            ),
        ).toThrow("chainId is required")
        expect(sign).not.toHaveBeenCalled()
    })

    it.each([
        ["zero", 0],
        ["negative", -1],
        ["fraction", 1.5],
        ["NaN", Number.NaN],
        ["Infinity", Number.POSITIVE_INFINITY],
        ["unsafe", Number.MAX_SAFE_INTEGER + 1],
    ])("rejects a %s chainId", (_label, chainId) => {
        expect(() => call(chainId, TANK)).toThrow(
            "chainId must be a positive safe integer",
        )
    })

    it("rejects a missing contractAddress", () => {
        expect(() => call(1, undefined)).toThrow("contractAddress is required")
    })

    it.each([
        ["empty", ""],
        ["bare prefix", "0x"],
        ["short", "0x" + "ab".repeat(19)],
        ["non-hex", "0x" + "gg".repeat(20)],
        ["not an address", "not-an-address"],
    ])("rejects a %s contractAddress", (_label, contractAddress) => {
        expect(() => call(1, contractAddress)).toThrow(
            "contractAddress must be a non-empty valid address",
        )
    })

    it.each(["0x...", "0X..."])(
        "rejects the %s placeholder",
        placeholder => {
            expect(() => call(1, placeholder)).toThrow(
                'contractAddress must not be the "0x..." placeholder',
            )
            expect(() =>
                methods.generateAtomicDepositAndBridgeSignature(
                    DUMMY_KEY,
                    PUBLIC_KEY,
                    1,
                    "usdc",
                    "1000",
                    "polygon",
                    RECIPIENT,
                    0,
                    1,
                    placeholder,
                ),
            ).toThrow('contractAddress must not be the "0x..." placeholder')
        },
    )

    it("signs the chainId and contractAddress it was given", () => {
        const keypair = forge.pki.ed25519.generateKeyPair()
        const sha = jest.spyOn(Hashing, "sha256")
        const result = call(
            1,
            TANK,
            keypair.privateKey as unknown as string,
        )
        const payload = JSON.parse(sha.mock.calls[0][0] as string)

        expect(payload.chainId).toBe(1)
        expect(payload.originChain).toBe("1")
        expect(payload.contractAddress).toBe(TANK)
        expect(JSON.stringify(payload)).not.toContain("11155111")
        expect(JSON.stringify(payload)).not.toContain("0x...")
        expect(result.signature).toMatch(/^0x[0-9a-f]{128}$/)
        expect(result.operation.method).toBe("executeAtomicDepositAndBridge")
    })

    it("accepts an explicit Sepolia chain id with a real contract address", () => {
        const keypair = forge.pki.ed25519.generateKeyPair()
        const sha = jest.spyOn(Hashing, "sha256")
        call(11155111, TANK, keypair.privateKey as unknown as string)
        const payload = JSON.parse(sha.mock.calls[0][0] as string)

        expect(payload.chainId).toBe(11155111)
        expect(payload.contractAddress).toBe(TANK)
    })
})
