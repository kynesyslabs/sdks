import { Cryptography } from "@/encryption"
import { NativeBridgeMethods } from "@/bridge"
import type { RPCRequest } from "@/types"

/**
 * Offline coverage for the public `NativeBridgeMethods` export.
 * `generateOperation` must reject an unsupported chain before it signs,
 * so the private key never lands on an RPC request.
 */
const PRIVATE_KEY = "example-key-here"
const PUBLIC_KEY = "ed25519-public-key"

function generateOperation(
    originChainType: string,
    originChain: string,
    destinationChainType: string,
    destinationChain: string,
): RPCRequest {
    return NativeBridgeMethods.generateOperation(
        PRIVATE_KEY,
        PUBLIC_KEY,
        originChainType as "EVM",
        originChain as "eth",
        destinationChainType as "EVM",
        destinationChain as "eth",
        "origin-address",
        "destination-address",
        "1000000",
        "USDC",
    )
}

const rejectedChains: ReadonlyArray<readonly [string, string, boolean, string]> = [
    [
        "not-a-chain",
        "EVM",
        true,
        "Invalid origin chain: not-a-chain is not a supported EVM",
    ],
    [
        "not-a-chain",
        "EVM",
        false,
        "Invalid destination chain: not-a-chain is not a supported EVM",
    ],
    ["ETH", "EVM", true, "Invalid origin chain: ETH is not a supported EVM"],
    ["eth", "SOLANA", true, "Invalid origin chain: eth is not a supported chain"],
    [
        "eth",
        "SOLANA",
        false,
        "Invalid destination chain: eth is not a supported chain",
    ],
    [
        "solana",
        "SOLANA",
        false,
        "Invalid destination chain: solana is not a supported chain",
    ],
    [
        "bitcoin",
        "BTC",
        true,
        "Invalid origin chain: bitcoin is not a supported chain",
    ],
]

const acceptedChains: ReadonlyArray<readonly [string, string, boolean]> = [
    ["eth", "EVM", true],
    ["base", "EVM", false],
    ["SOLANA", "SOLANA", true],
    ["SOLANA", "SOLANA", false],
]

describe("NativeBridgeMethods.validateChain", () => {
    it.each(rejectedChains)(
        "rejects %s as %s (origin=%s)",
        (chain, chainType, isOrigin, message) => {
            expect(() =>
                NativeBridgeMethods.validateChain(chain, chainType, isOrigin),
            ).toThrow(message)
        },
    )

    it.each(acceptedChains)(
        "accepts %s as %s (origin=%s)",
        (chain, chainType, isOrigin) => {
            expect(() =>
                NativeBridgeMethods.validateChain(chain, chainType, isOrigin),
            ).not.toThrow()
        },
    )
})

describe("NativeBridgeMethods.generateOperation", () => {
    let sign: jest.SpyInstance
    let fetches: string[]
    let fetchSpy: jest.SpyInstance

    beforeEach(() => {
        fetches = []
        sign = jest.spyOn(Cryptography, "sign")
        fetchSpy = jest
            .spyOn(globalThis, "fetch")
            .mockImplementation(async (input, init) => {
                const body = typeof init?.body === "string" ? init.body : ""
                fetches.push(`${String(input)}\n${body}`)
                throw new Error("offline")
            })
    })

    afterEach(() => {
        sign.mockRestore()
        fetchSpy.mockRestore()
    })

    function rejectWithoutRequest(
        originChainType: string,
        originChain: string,
        destinationChainType: string,
        destinationChain: string,
        message: string,
    ) {
        let request: RPCRequest | undefined
        let thrown: unknown
        try {
            request = generateOperation(
                originChainType,
                originChain,
                destinationChainType,
                destinationChain,
            )
        } catch (error) {
            thrown = error
        }

        expect(JSON.stringify(request ?? null)).not.toContain(PRIVATE_KEY)
        expect(request).toBeUndefined()
        expect(thrown).toBeInstanceOf(Error)
        expect((thrown as Error).message).toBe(message)
        expect((thrown as Error).message).not.toContain(PRIVATE_KEY)
        expect(sign).not.toHaveBeenCalled()
        expect(JSON.stringify(sign.mock.calls)).not.toContain(PRIVATE_KEY)
        expect(fetches.join("\n")).not.toContain(PRIVATE_KEY)
    }

    it("rejects an unsupported origin EVM chain before signing", () => {
        rejectWithoutRequest(
            "EVM",
            "not-a-chain",
            "SOLANA",
            "SOLANA",
            "Invalid origin chain: not-a-chain is not a supported EVM",
        )
    })

    it("rejects an unsupported destination EVM chain before signing", () => {
        rejectWithoutRequest(
            "EVM",
            "eth",
            "EVM",
            "not-a-chain",
            "Invalid destination chain: not-a-chain is not a supported EVM",
        )
    })

    it("rejects an unsupported origin non-EVM chain before signing", () => {
        rejectWithoutRequest(
            "SOLANA",
            "eth",
            "EVM",
            "polygon",
            "Invalid origin chain: eth is not a supported chain",
        )
    })

    it("rejects an unsupported destination non-EVM chain before signing", () => {
        rejectWithoutRequest(
            "EVM",
            "optimism",
            "SOLANA",
            "bitcoin",
            "Invalid destination chain: bitcoin is not a supported chain",
        )
    })

    it("reports the origin chain when both chains are unsupported", () => {
        rejectWithoutRequest(
            "EVM",
            "nope",
            "SOLANA",
            "also-nope",
            "Invalid origin chain: nope is not a supported EVM",
        )
    })
})
