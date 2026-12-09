/**
 * Offline edge cases for native-bridge serialization and Rubic RPC envelopes.
 *
 * Keys are generated in-process from fixed seeds. `Demos` is stubbed, so
 * nothing in this file opens a socket.
 */
import forge from "node-forge"

import {
    NativeBridgeMethods,
    NativeBridgeSupportedChains,
    NativeBridgeSupportedEVMChains,
    NativeBridgeSupportedStablecoins,
    NativeBridgeUSDCAbi,
    NativeBridgeUSDCContracts,
    RubicBridge,
    supportedEVMChains,
    supportedNonEVMChains,
    validateChain,
} from "@/bridge"
import {
    supportedChains,
    supportedEVMChains as evmChainsFromTypes,
    supportedNonEVMChains as nonEvmChainsFromTypes,
    supportedStablecoins,
    usdcAbi,
    usdcContracts,
} from "@/bridge/nativeBridgeTypes"
import type {
    BridgeOperationCompiled,
    EVMTankData,
    NativeBridgeTxPayload,
    SolanaTankData,
} from "@/bridge/nativeBridgeTypes"
import {
    Cryptography,
    Hashing,
    hexToUint8Array,
    uint8ArrayToHex,
} from "@/encryption"
import type { RPCResponse } from "@/types"
import type { BridgeTradePayload } from "@/types/bridge/bridgeTradePayload"
import type { RubicTradeWirePayload } from "@/types/bridge/rubicTradeWirePayload"
import type { Transaction } from "@/types/blockchain/Transaction"
import type { Demos } from "@/websdk"

const ORIGIN = "0x" + "11".repeat(32)
const DESTINATION = "So11111111111111111111111111111111111111112"
const HUGE_UINT =
    "115792089237316195423570985008687907853269984665640564039457584007913129639935"

function throwawayIdentity(seedByte: number) {
    const seed = String.fromCharCode(...new Array<number>(32).fill(seedByte))
    const keypair = forge.pki.ed25519.generateKeyPair({ seed })
    const privateKeyBytes = keypair.privateKey as Uint8Array
    const publicKeyBytes = keypair.publicKey as Uint8Array
    return {
        /** `generateOperation` is typed as `string` but signs the raw key bytes. */
        privateKey: privateKeyBytes as unknown as string,
        privateKeyBytes,
        publicKey: uint8ArrayToHex(publicKeyBytes),
        publicKeyBytes,
    }
}

const signer = throwawayIdentity(7)
const otherSigner = throwawayIdentity(9)

const SEPOLIA = 11155111
const CONTRACT = "0x" + "c0".repeat(20)
const OTHER_CONTRACT = "0x" + "d1".repeat(20)

function expectHexSignature(
    hexSignature: string,
    message: object,
    publicKey: Uint8Array,
): void {
    const hash = Hashing.sha256(JSON.stringify(message))
    expect(hexSignature).toMatch(/^0x[0-9a-f]{128}$/)
    expect(
        Cryptography.verify(hash, hexToUint8Array(hexSignature), publicKey),
    ).toBe(true)
}

function operationBody(amount = "1000000") {
    return {
        demoAddress: signer.publicKey,
        originChainType: "EVM" as const,
        originChain: "eth" as const,
        destinationChainType: "SOLANA" as const,
        destinationChain: "SOLANA" as const,
        originAddress: ORIGIN,
        destinationAddress: DESTINATION,
        amount,
        token: "USDC" as const,
        txHash: "",
        status: "empty" as const,
    }
}

function evmCompiled(
    amountExpected: EVMTankData["amountExpected"] = HUGE_UINT,
): BridgeOperationCompiled {
    return {
        content: {
            operation: {
                ...operationBody(),
                txHash: "0xfeed",
                status: "pending",
            },
            tankData: {
                type: "evm",
                abi: ["function balanceOf(address owner) view returns (uint256)"],
                address: usdcContracts.ETHEREUM,
                amountExpected,
            },
            bridgeId: "bridge-evm-1",
            validUntil: 880_001,
        },
        signature: { type: "ed25519", data: "node-sig" },
        rpcPublicKey: "0x" + "22".repeat(32),
    }
}

function solanaCompiled(): BridgeOperationCompiled {
    const tank: SolanaTankData = {
        type: "solana",
        address: usdcContracts.SOLANA,
        amountExpected: 42,
    }
    return {
        content: {
            operation: {
                ...operationBody("1"),
                originChainType: "SOLANA",
                originChain: "SOLANA",
                destinationChainType: "EVM",
                destinationChain: "base",
            },
            tankData: tank,
            bridgeId: "bridge-sol-9",
            validUntil: 12,
        },
        signature: { type: "ed25519", data: "node-sig" },
        rpcPublicKey: "0x" + "33".repeat(32),
    }
}

function stubSigner(confirmedNonce = 4) {
    const getAddressNonce = jest.fn(async (_address: string) => confirmedNonce)
    const sign = jest.fn(async (tx: Transaction) => tx)
    const demos = { getAddressNonce, sign, _nonceReserver: () => undefined } as unknown as Demos
    return { demos, getAddressNonce, sign }
}

interface BridgeEnvelope {
    method: string
    params: Array<{
        method: string
        chain: string
        params: unknown[]
    }>
}

function bridgePayload(tx: Transaction): NativeBridgeTxPayload {
    const data = tx.content.data
    if (data[0] !== "nativeBridge") {
        throw new Error(`expected nativeBridge data, got ${String(data[0])}`)
    }
    return data[1]
}

function stubRpc(response?: RPCResponse) {
    const body: RPCResponse = response ?? {
        result: 200,
        response: { quoted: true },
        require_reply: false,
        extra: { trace: "offline" },
    }
    const rpcCall = jest.fn(
        async (_request: BridgeEnvelope, _confirm?: boolean) => body,
    )
    const demos = { rpcCall } as unknown as Demos
    return { demos, rpcCall, body }
}

describe("bridge chain tables", () => {
    test("barrel re-exports the same chain and USDC tables", () => {
        expect(supportedEVMChains).toBe(evmChainsFromTypes)
        expect(supportedNonEVMChains).toBe(nonEvmChainsFromTypes)
        expect(NativeBridgeSupportedEVMChains).toBe(evmChainsFromTypes)
        expect(NativeBridgeSupportedChains).toBe(supportedChains)
        expect(NativeBridgeSupportedStablecoins).toBe(supportedStablecoins)
        expect(NativeBridgeUSDCContracts).toBe(usdcContracts)
        expect(NativeBridgeUSDCAbi).toBe(usdcAbi)
    })

    test("supported chain and stablecoin lists stay disjoint and exact", () => {
        expect([...supportedChains]).toEqual(["EVM", "SOLANA"])
        expect([...supportedStablecoins]).toEqual(["USDC"])
        expect([...supportedEVMChains]).toEqual([
            "eth",
            "polygon",
            "bsc",
            "arbitrum",
            "optimism",
            "avalanche",
            "base",
        ])
        expect([...supportedNonEVMChains]).toEqual(["SOLANA"])
        const evm = new Set<string>(supportedEVMChains)
        for (const chain of supportedNonEVMChains) {
            expect(evm.has(chain)).toBe(false)
        }
    })

    test("USDC table has one unique address per chain key", () => {
        expect(Object.keys(usdcContracts).sort()).toEqual([
            "ARBITRUM",
            "AVALANCHE",
            "BASE",
            "BSC",
            "ETHEREUM",
            "OPTIMISM",
            "POLYGON",
            "SOLANA",
        ])
        const values = Object.values(usdcContracts)
        expect(new Set(values).size).toBe(values.length)
        for (const [chain, address] of Object.entries(usdcContracts)) {
            expect(address.length).toBeGreaterThan(0)
            if (chain === "SOLANA") {
                expect(address.startsWith("0x")).toBe(false)
            } else {
                expect(address).toMatch(/^0x[0-9a-fA-F]{40}$/)
            }
        }
        expect([...usdcAbi]).toEqual([
            "function balanceOf(address owner) view returns (uint256)",
            "function decimals() view returns (uint8)",
        ])
    })
})

describe("validateChain", () => {
    test.each(supportedEVMChains)(
        "public and method validators accept EVM chain %s",
        chain => {
            expect(() => validateChain(chain, true)).not.toThrow()
            expect(() => validateChain(chain, false)).not.toThrow()
            expect(() =>
                NativeBridgeMethods.validateChain(chain, "EVM", true),
            ).not.toThrow()
            expect(() =>
                NativeBridgeMethods.validateChain(chain, "EVM", false),
            ).not.toThrow()
        },
    )

    test("public validator accepts SOLANA and the method validator accepts any non-EVM type label", () => {
        expect(() => validateChain("SOLANA", true)).not.toThrow()
        expect(() => validateChain("SOLANA", false)).not.toThrow()
        expect(() =>
            NativeBridgeMethods.validateChain("SOLANA", "SOLANA", true),
        ).not.toThrow()
        expect(() =>
            NativeBridgeMethods.validateChain("SOLANA", "other", false),
        ).not.toThrow()
    })

    test("public validator rejects unknown, empty, and mis-cased names before the method validator", () => {
        expect(() => validateChain("bitcoin", true)).toThrow(
            "Invalid origin chain: bitcoin is not supported",
        )
        expect(() => validateChain("", false)).toThrow(
            "Invalid destination chain:  is not supported",
        )
        expect(() => validateChain("ETH", true)).toThrow(
            "Invalid origin chain: ETH is not supported",
        )
        expect(() => validateChain("solana", false)).toThrow(
            "Invalid destination chain: solana is not supported",
        )
        expect(() => validateChain(" eth", true)).toThrow(
            "Invalid origin chain:  eth is not supported",
        )
    })

    test("method validator names the chain family and the origin or destination side", () => {
        expect(() =>
            NativeBridgeMethods.validateChain("bitcoin", "EVM", true),
        ).toThrow("Invalid origin chain: bitcoin is not a supported EVM")
        expect(() =>
            NativeBridgeMethods.validateChain("bitcoin", "EVM", false),
        ).toThrow(
            "Invalid destination chain: bitcoin is not a supported EVM",
        )
        expect(() =>
            NativeBridgeMethods.validateChain("eth", "SOLANA", true),
        ).toThrow("Invalid origin chain: eth is not a supported chain")
        expect(() =>
            NativeBridgeMethods.validateChain("SOLANA", "EVM", false),
        ).toThrow(
            "Invalid destination chain: SOLANA is not a supported EVM",
        )
        // Only the exact label "EVM" selects the EVM list. "evm" falls through.
        expect(() =>
            NativeBridgeMethods.validateChain("eth", "evm", true),
        ).toThrow("Invalid origin chain: eth is not a supported chain")
    })
})

describe("generateOperation", () => {
    test("serializes an empty cross-chain operation and signs its canonical JSON", () => {
        const rpc = NativeBridgeMethods.generateOperation(
            signer.privateKey,
            signer.publicKey,
            "EVM",
            "eth",
            "SOLANA",
            "SOLANA",
            ORIGIN,
            DESTINATION,
            HUGE_UINT,
            "USDC",
        )
        const operation = operationBody(HUGE_UINT)

        expect(rpc.method).toBe("nativeBridge")
        expect(rpc.params).toHaveLength(2)
        expect(rpc.params[0]).toEqual(operation)
        expect(JSON.stringify(rpc.params[0])).toBe(JSON.stringify(operation))
        expect(typeof rpc.params[0].amount).toBe("string")

        // The RPC carries the signature as lossless hex (#298), not a UTF-8
        // decode of the raw bytes.
        const raw = Cryptography.sign(Hashing.sha256(JSON.stringify(operation)), signer.privateKeyBytes)
        expect(rpc.params[1]).toBe(uint8ArrayToHex(raw))
        expectHexSignature(String(rpc.params[1]), operation, signer.publicKeyBytes)
    })

    test("same inputs and key reproduce the payload; a second key changes only the signature", () => {
        const first = NativeBridgeMethods.generateOperation(
            signer.privateKey,
            signer.publicKey,
            "SOLANA",
            "SOLANA",
            "EVM",
            "base",
            ORIGIN,
            DESTINATION,
            "0",
            "USDC",
        )
        const again = NativeBridgeMethods.generateOperation(
            signer.privateKey,
            signer.publicKey,
            "SOLANA",
            "SOLANA",
            "EVM",
            "base",
            ORIGIN,
            DESTINATION,
            "0",
            "USDC",
        )
        const other = NativeBridgeMethods.generateOperation(
            otherSigner.privateKey,
            signer.publicKey,
            "SOLANA",
            "SOLANA",
            "EVM",
            "base",
            ORIGIN,
            DESTINATION,
            "0",
            "USDC",
        )

        expect(again).toEqual(first)
        expect(other.params[0]).toEqual(first.params[0])
        expect(other.params[1]).not.toBe(first.params[1])
    })

    test("allows the same chain on both sides and does not whitelist the token string", () => {
        const rpc = NativeBridgeMethods.generateOperation(
            signer.privateKey,
            signer.publicKey,
            "EVM",
            "polygon",
            "EVM",
            "polygon",
            "",
            "",
            "",
            "DAI" as "USDC",
        )
        expect(rpc.params[0]).toMatchObject({
            originChain: "polygon",
            destinationChain: "polygon",
            originAddress: "",
            destinationAddress: "",
            amount: "",
            token: "DAI",
            txHash: "",
            status: "empty",
        })
    })

    test("a reordered JSON object is a different signed message", () => {
        const rpc = NativeBridgeMethods.generateOperation(
            signer.privateKey,
            signer.publicKey,
            "EVM",
            "eth",
            "EVM",
            "optimism",
            ORIGIN,
            DESTINATION,
            "5",
            "USDC",
        )
        const operation = rpc.params[0]
        const canonical = Hashing.sha256(JSON.stringify(operation))
        const reordered = Hashing.sha256(
            JSON.stringify({
                status: operation.status,
                txHash: operation.txHash,
                token: operation.token,
                amount: operation.amount,
                destinationAddress: operation.destinationAddress,
                originAddress: operation.originAddress,
                destinationChain: operation.destinationChain,
                destinationChainType: operation.destinationChainType,
                originChain: operation.originChain,
                originChainType: operation.originChainType,
                demoAddress: operation.demoAddress,
            }),
        )
        const raw = Cryptography.sign(canonical, signer.privateKeyBytes)
        expect(reordered).not.toBe(canonical)
        expect(Cryptography.verify(reordered, raw, signer.publicKeyBytes)).toBe(
            false,
        )
    })

    test("rejects an invalid origin before the destination is considered", () => {
        expect(() =>
            NativeBridgeMethods.generateOperation(
                signer.privateKey,
                signer.publicKey,
                "EVM",
                "nope" as "eth",
                "EVM",
                "also-nope" as "eth",
                ORIGIN,
                DESTINATION,
                "1",
                "USDC",
            ),
        ).toThrow("Invalid origin chain: nope is not a supported EVM")
    })

    test("rejects a destination or a chain-type mismatch after the origin passes", () => {
        expect(() =>
            NativeBridgeMethods.generateOperation(
                signer.privateKey,
                signer.publicKey,
                "EVM",
                "eth",
                "SOLANA",
                "eth",
                ORIGIN,
                DESTINATION,
                "1",
                "USDC",
            ),
        ).toThrow("Invalid destination chain: eth is not a supported chain")

        expect(() =>
            NativeBridgeMethods.generateOperation(
                signer.privateKey,
                signer.publicKey,
                "EVM",
                "SOLANA",
                "EVM",
                "eth",
                ORIGIN,
                DESTINATION,
                "1",
                "USDC",
            ),
        ).toThrow("Invalid origin chain: SOLANA is not a supported EVM")

        expect(() =>
            NativeBridgeMethods.generateOperation(
                signer.privateKey,
                signer.publicKey,
                "SOLANA",
                "eth",
                "EVM",
                "base",
                ORIGIN,
                DESTINATION,
                "1",
                "USDC",
            ),
        ).toThrow("Invalid origin chain: eth is not a supported chain")
    })

    test("detached generateOperation has no validateChain receiver", () => {
        const { generateOperation } = NativeBridgeMethods
        expect(() =>
            generateOperation(
                signer.privateKey,
                signer.publicKey,
                "EVM",
                "eth",
                "EVM",
                "base",
                ORIGIN,
                DESTINATION,
                "1",
                "USDC",
            ),
        ).toThrow(TypeError)
    })
})

describe("generateOperationTx", () => {
    const fixedNow = 1_736_899_200_000

    beforeEach(() => {
        jest.useFakeTimers()
        jest.setSystemTime(fixedNow)
    })

    afterEach(() => {
        jest.useRealTimers()
    })

    test("builds a reflexive zero-amount nativeBridge tx and returns the signed object", async () => {
        const compiled = evmCompiled()
        const { demos, getAddressNonce, sign } = stubSigner()
        const signed = await NativeBridgeMethods.generateOperationTx(
            compiled,
            demos,
            { nonce: 0 },
        )
        const tx = sign.mock.calls[0][0]

        expect(getAddressNonce).not.toHaveBeenCalled()
        expect(sign).toHaveBeenCalledTimes(1)
        expect(signed).toBe(tx)
        expect(tx).toMatchObject({
            hash: "",
            status: "empty",
            blockNumber: 0,
            ed25519_signature: "",
            signature: { type: "ed25519", data: "" },
            content: {
                type: "nativeBridge",
                from: ORIGIN,
                to: ORIGIN,
                from_ed25519_address: signer.publicKey,
                amount: 0,
                gcr_edits: [],
                nonce: 0,
                timestamp: fixedNow,
                transaction_fee: {
                    network_fee: 0,
                    rpc_fee: 0,
                    additional_fee: 0,
                    rpc_address: null,
                },
            },
        })
        const payload = bridgePayload(tx)
        expect(tx.content.data).toEqual([
            "nativeBridge",
            { operation: compiled, bridgeId: "bridge-evm-1" },
        ])
        expect(payload.operation).toBe(compiled)
        expect(payload.operation.content.tankData.amountExpected).toBe(HUGE_UINT)
    })

    test("preserves a Solana tank and copies bridgeId from the compiled content", async () => {
        const compiled = solanaCompiled()
        const { demos, sign } = stubSigner()
        await NativeBridgeMethods.generateOperationTx(compiled, demos, {
            nonce: 3,
        })
        const tx = sign.mock.calls[0][0]
        const payload = bridgePayload(tx)
        expect(payload).toEqual({
            operation: compiled,
            bridgeId: "bridge-sol-9",
        })
        expect(payload.operation.content.tankData).toEqual({
            type: "solana",
            address: usdcContracts.SOLANA,
            amountExpected: 42,
        })
        expect(tx.content.from).toBe(ORIGIN)
        expect(tx.content.to).toBe(ORIGIN)
    })

    test("omitted nonce reads the demo address and stores confirmed + 1, unchecked", async () => {
        const compiled = evmCompiled()
        const fetched = stubSigner(8)
        await NativeBridgeMethods.generateOperationTx(compiled, fetched.demos)
        expect(fetched.getAddressNonce).toHaveBeenCalledTimes(1)
        expect(fetched.getAddressNonce).toHaveBeenCalledWith(signer.publicKey)
        expect(fetched.sign.mock.calls[0][0].content.nonce).toBe(9)

        const emptyOptions = stubSigner(8)
        await NativeBridgeMethods.generateOperationTx(
            compiled,
            emptyOptions.demos,
            {},
        )
        expect(emptyOptions.getAddressNonce).toHaveBeenCalledTimes(1)
        expect(emptyOptions.sign.mock.calls[0][0].content.nonce).toBe(9)

        const fractional = stubSigner(1.5)
        await NativeBridgeMethods.generateOperationTx(
            compiled,
            fractional.demos,
        )
        expect(fractional.sign.mock.calls[0][0].content.nonce).toBe(2.5)

        const negative = stubSigner(-1)
        await NativeBridgeMethods.generateOperationTx(compiled, negative.demos)
        expect(negative.sign.mock.calls[0][0].content.nonce).toBe(0)
    })

    test.each([
        [-1, "Invalid nonce: expected a non-negative integer, got -1"],
        [1.5, "Invalid nonce: expected a non-negative integer, got 1.5"],
        [Number.NaN, "Invalid nonce: expected a non-negative integer, got NaN"],
        [
            Number.POSITIVE_INFINITY,
            "Invalid nonce: expected a non-negative integer, got Infinity",
        ],
        ["3" as unknown as number, "Invalid nonce: expected a non-negative integer, got 3"],
    ])("rejects explicit nonce %p before sign", async (nonce, message) => {
        const { demos, getAddressNonce, sign } = stubSigner()
        await expect(
            NativeBridgeMethods.generateOperationTx(evmCompiled(), demos, {
                nonce,
            }),
        ).rejects.toThrow(message)
        expect(getAddressNonce).not.toHaveBeenCalled()
        expect(sign).not.toHaveBeenCalled()
    })

    test("propagates a signer failure", async () => {
        const { demos, sign } = stubSigner()
        sign.mockRejectedValueOnce(new Error("wallet locked"))
        await expect(
            NativeBridgeMethods.generateOperationTx(evmCompiled(), demos, {
                nonce: 1,
            }),
        ).rejects.toThrow("wallet locked")
    })
})

describe("gasless bridge encoding", () => {
    const bridgeMessage = (
        nonce: number,
        amount: string,
        bridgeFeeBps: number,
    ) => ({
        action: "LIQUIDITY_TANK_BRIDGE",
        user: signer.publicKey,
        nonce,
        originChain: "eth",
        destChain: "SOLANA",
        token: usdcContracts.ETHEREUM,
        recipient: DESTINATION,
        amount,
        bridgeFeeBps,
    })

    test("bridge signature covers the canonical message and defaults the fee to 0", () => {
        const explicit = NativeBridgeMethods.generateGaslessBridgeSignature(
            signer.privateKey,
            signer.publicKey,
            0,
            "eth",
            "SOLANA",
            usdcContracts.ETHEREUM,
            DESTINATION,
            "10",
            0,
        )
        const omitted = NativeBridgeMethods.generateGaslessBridgeSignature(
            signer.privateKey,
            signer.publicKey,
            0,
            "eth",
            "SOLANA",
            usdcContracts.ETHEREUM,
            DESTINATION,
            "10",
        )
        expect(omitted).toBe(explicit)
        expectHexSignature(explicit, bridgeMessage(0, "10", 0), signer.publicKeyBytes)

        const otherNonce = NativeBridgeMethods.generateGaslessBridgeSignature(
            signer.privateKey,
            signer.publicKey,
            1,
            "eth",
            "SOLANA",
            usdcContracts.ETHEREUM,
            DESTINATION,
            "10",
            0,
        )
        const otherAmount = NativeBridgeMethods.generateGaslessBridgeSignature(
            signer.privateKey,
            signer.publicKey,
            0,
            "eth",
            "SOLANA",
            usdcContracts.ETHEREUM,
            DESTINATION,
            "10.0",
            0,
        )
        const negativeFee = NativeBridgeMethods.generateGaslessBridgeSignature(
            signer.privateKey,
            signer.publicKey,
            0,
            "eth",
            "SOLANA",
            usdcContracts.ETHEREUM,
            DESTINATION,
            "10",
            -1,
        )
        expect(otherNonce).not.toBe(explicit)
        expect(otherAmount).not.toBe(explicit)
        expectHexSignature(
            negativeFee,
            bridgeMessage(0, "10", -1),
            signer.publicKeyBytes,
        )
        expect(
            Cryptography.verify(
                Hashing.sha256(JSON.stringify(bridgeMessage(0, "10", 0))),
                hexToUint8Array(negativeFee),
                signer.publicKeyBytes,
            ),
        ).toBe(false)
    })

    test("deposit signature binds usdc address, amount, and chain key", () => {
        const signature = NativeBridgeMethods.generateGaslessDepositSignature(
            signer.privateKey,
            signer.publicKey,
            4,
            usdcContracts.BASE,
            "0",
            "base.sepolia",
        )
        expectHexSignature(
            signature,
            {
                action: "LIQUIDITY_TANK_DEPOSIT",
                user: signer.publicKey,
                nonce: 4,
                usdcAddress: usdcContracts.BASE,
                amount: "0",
                chainKey: "base.sepolia",
            },
            signer.publicKeyBytes,
        )
        const changed = NativeBridgeMethods.generateGaslessDepositSignature(
            otherSigner.privateKey,
            signer.publicKey,
            4,
            usdcContracts.BASE,
            "0",
            "base.sepolia",
        )
        expect(changed).not.toBe(signature)
    })

    test("bridge and deposit RPC envelopes pass the signature through, including an empty one", () => {
        const bridgeRpc = NativeBridgeMethods.generateGaslessBridgeOperation(
            signer.publicKey,
            "",
            -5,
            "eth",
            "polygon",
            usdcContracts.ETHEREUM,
            DESTINATION,
            HUGE_UINT,
        )
        expect(bridgeRpc).toEqual({
            method: "initiateGaslessBridge",
            params: [
                {
                    user: signer.publicKey,
                    signature: "",
                    nonce: -5,
                    originChain: "eth",
                    destChain: "polygon",
                    token: usdcContracts.ETHEREUM,
                    recipient: DESTINATION,
                    amount: HUGE_UINT,
                    bridgeFeeBps: 0,
                },
            ],
        })

        const depositRpc = NativeBridgeMethods.generateGaslessDepositOperation(
            signer.publicKey,
            "0xnot-a-signature",
            2,
            "eth.sepolia",
            usdcContracts.ETHEREUM,
            "1",
        )
        expect(depositRpc).toEqual({
            method: "executeGaslessDeposit",
            params: [
                {
                    user: signer.publicKey,
                    signature: "0xnot-a-signature",
                    nonce: 2,
                    chainKey: "eth.sepolia",
                    usdcAddress: usdcContracts.ETHEREUM,
                    amount: "1",
                },
            ],
        })
    })

    test("complete flow lowercases the origin into a sepolia key unless NODE_ENV is production", () => {
        const previous = process.env.NODE_ENV
        try {
            process.env.NODE_ENV = "test"
            const testnet = NativeBridgeMethods.generateCompleteGaslessBridge(
                signer.privateKey,
                signer.publicKey,
                3,
                "ETH",
                "polygon",
                usdcContracts.ETHEREUM,
                DESTINATION,
                "42",
                15,
            )
            process.env.NODE_ENV = "production"
            const mainnet = NativeBridgeMethods.generateCompleteGaslessBridge(
                signer.privateKey,
                signer.publicKey,
                3,
                "ETH",
                "polygon",
                usdcContracts.ETHEREUM,
                DESTINATION,
                "42",
                15,
            )
            delete process.env.NODE_ENV
            const unset = NativeBridgeMethods.generateCompleteGaslessBridge(
                signer.privateKey,
                signer.publicKey,
                3,
                "",
                "polygon",
                usdcContracts.ETHEREUM,
                DESTINATION,
                "42",
            )

            expect(testnet.depositOperation.params[0].chainKey).toBe("eth.sepolia")
            expect(mainnet.depositOperation.params[0].chainKey).toBe("eth.mainnet")
            expect(unset.depositOperation.params[0].chainKey).toBe(".sepolia")
            // The returned signature authorizes the bridge, which does not
            // include the env-derived chain key. The deposit signature does.
            expect(testnet.signature).toBe(mainnet.signature)
            expect(testnet.depositOperation.params[0].signature).not.toBe(
                mainnet.depositOperation.params[0].signature,
            )

            expect(testnet.bridgeOperation).toEqual({
                method: "initiateGaslessBridge",
                params: [
                    {
                        user: signer.publicKey,
                        signature: testnet.signature,
                        nonce: 3,
                        originChain: "ETH",
                        destChain: "polygon",
                        token: usdcContracts.ETHEREUM,
                        recipient: DESTINATION,
                        amount: "42",
                        bridgeFeeBps: 15,
                    },
                ],
            })
            expect(testnet.depositOperation.params[0]).toMatchObject({
                nonce: 4,
                usdcAddress: usdcContracts.ETHEREUM,
                amount: "42",
                chainKey: "eth.sepolia",
            })
            expect(testnet.depositOperation.params[0].signature).not.toBe(
                testnet.signature,
            )
            expectHexSignature(
                testnet.signature,
                {
                    action: "LIQUIDITY_TANK_BRIDGE",
                    user: signer.publicKey,
                    nonce: 3,
                    originChain: "ETH",
                    destChain: "polygon",
                    token: usdcContracts.ETHEREUM,
                    recipient: DESTINATION,
                    amount: "42",
                    bridgeFeeBps: 15,
                },
                signer.publicKeyBytes,
            )
            expectHexSignature(
                String(testnet.depositOperation.params[0].signature),
                {
                    action: "LIQUIDITY_TANK_DEPOSIT",
                    user: signer.publicKey,
                    nonce: 4,
                    usdcAddress: usdcContracts.ETHEREUM,
                    amount: "42",
                    chainKey: "eth.sepolia",
                },
                signer.publicKeyBytes,
            )
            expect(unset.bridgeOperation.params[0].bridgeFeeBps).toBe(0)
        } finally {
            if (previous === undefined) {
                delete process.env.NODE_ENV
            } else {
                process.env.NODE_ENV = previous
            }
        }
    })

    test("detached complete-flow helper has no signature receiver", () => {
        const { generateCompleteGaslessBridge } = NativeBridgeMethods
        expect(() =>
            generateCompleteGaslessBridge(
                signer.privateKey,
                signer.publicKey,
                1,
                "eth",
                "base",
                usdcContracts.ETHEREUM,
                DESTINATION,
                "1",
            ),
        ).toThrow(TypeError)
    })
})

describe("atomic deposit and bridge encoding", () => {
    function atomicMessage(overrides?: {
        nonce?: number
        chainId?: number
        contractAddress?: string
        bridgeFeeBps?: number
        depositAmount?: string
        tokenName?: string
        destChain?: string
    }) {
        const chainId = overrides?.chainId ?? SEPOLIA
        return {
            action: "LIQUIDITY_TANK_DEPOSIT_AND_BRIDGE",
            user: signer.publicKey,
            nonce: overrides?.nonce ?? 0,
            tokenName: overrides?.tokenName ?? "usdc",
            depositAmount: overrides?.depositAmount ?? "999",
            originChain: chainId.toString(),
            destChain: overrides?.destChain ?? "polygon",
            recipient: DESTINATION,
            bridgeFeeBps: overrides?.bridgeFeeBps ?? 0,
            chainId,
            contractAddress: overrides?.contractAddress ?? CONTRACT,
        }
    }

    test("needs an explicit chain id and a real contract address (#298)", () => {
        const call = (chainId?: number, contract?: string) => () =>
            NativeBridgeMethods.generateAtomicDepositAndBridge(
                signer.privateKey, signer.publicKey, 0, "usdc", "999", "polygon", DESTINATION, 0, chainId, contract,
            )
        expect(call()).toThrow("chainId is required")
        expect(call(SEPOLIA)).toThrow("contractAddress is required")
        expect(call(SEPOLIA, "0x...")).toThrow("placeholder")
        expect(call(SEPOLIA, "0xabc")).toThrow("valid address")
    })

    test("defaults chain key and fee, and signs chainId as originChain", () => {
        const result = NativeBridgeMethods.generateAtomicDepositAndBridge(
            signer.privateKey,
            signer.publicKey,
            0,
            "usdc",
            "999",
            "polygon",
            DESTINATION,
            undefined,
            SEPOLIA,
            CONTRACT,
        )
        expect(result.operation).toEqual({
            method: "executeAtomicDepositAndBridge",
            params: [
                {
                    user: signer.publicKey,
                    signature: result.signature,
                    nonce: 0,
                    chainKey: "eth.sepolia",
                    tokenName: "usdc",
                    depositAmount: "999",
                    destChain: "polygon",
                    recipient: DESTINATION,
                    bridgeFeeBps: 0,
                },
            ],
        })
        expect(result.operation.params[0]).not.toHaveProperty("chainId")
        expect(result.operation.params[0]).not.toHaveProperty("contractAddress")
        expectHexSignature(result.signature, atomicMessage(), signer.publicKeyBytes)

        const splitSignature =
            NativeBridgeMethods.generateAtomicDepositAndBridgeSignature(
                signer.privateKey,
                signer.publicKey,
                0,
                "usdc",
                "999",
                "polygon",
                DESTINATION,
                0,
                SEPOLIA,
                CONTRACT,
            )
        const splitOperation =
            NativeBridgeMethods.generateAtomicDepositAndBridgeOperation(
                signer.publicKey,
                splitSignature,
                0,
                "eth.sepolia",
                "usdc",
                "999",
                "polygon",
                DESTINATION,
                0,
            )
        expect(result.signature).toBe(splitSignature)
        expect(result.operation).toEqual(splitOperation)
    })

    test("contract address changes the signature and stays out of the RPC body", () => {
        const shared = [
            signer.privateKey,
            signer.publicKey,
            6,
            "eth",
            HUGE_UINT,
            "arbitrum",
            DESTINATION,
            25,
            8453,
        ] as const
        const first = NativeBridgeMethods.generateAtomicDepositAndBridge(
            ...shared,
            CONTRACT,
            "base.mainnet",
        )
        const second = NativeBridgeMethods.generateAtomicDepositAndBridge(
            ...shared,
            OTHER_CONTRACT,
            "base.mainnet",
        )
        const { signature: firstSig, ...firstRest } = first.operation.params[0]
        const { signature: secondSig, ...secondRest } = second.operation.params[0]

        expect(first.signature).toBe(firstSig)
        expect(firstRest).toEqual(secondRest)
        expect(firstRest).toMatchObject({
            nonce: 6,
            chainKey: "base.mainnet",
            tokenName: "eth",
            depositAmount: HUGE_UINT,
            destChain: "arbitrum",
            bridgeFeeBps: 25,
        })
        expect(firstSig).not.toBe(secondSig)
        const signedMessage = atomicMessage({
            nonce: 6,
            chainId: 8453,
            contractAddress: CONTRACT,
            bridgeFeeBps: 25,
            depositAmount: HUGE_UINT,
            tokenName: "eth",
            destChain: "arbitrum",
        })
        expectHexSignature(first.signature, signedMessage, signer.publicKeyBytes)
        // originChain in the signed message is the chain id, not the destination.
        expect(
            Cryptography.verify(
                Hashing.sha256(
                    JSON.stringify({ ...signedMessage, originChain: "arbitrum" }),
                ),
                hexToUint8Array(first.signature),
                signer.publicKeyBytes,
            ),
        ).toBe(false)
    })

    test("operation builder keeps a caller-supplied signature and defaults the fee", () => {
        const rpc = NativeBridgeMethods.generateAtomicDepositAndBridgeOperation(
            signer.publicKey,
            "sig-bytes",
            0,
            "bsc.testnet",
            "usdc",
            "00",
            "eth",
            "",
        )
        expect(rpc.method).toBe("executeAtomicDepositAndBridge")
        expect(rpc.params).toEqual([
            {
                user: signer.publicKey,
                signature: "sig-bytes",
                nonce: 0,
                chainKey: "bsc.testnet",
                tokenName: "usdc",
                depositAmount: "00",
                destChain: "eth",
                recipient: "",
                bridgeFeeBps: 0,
            },
        ])
    })

    test("detached atomic helper has no signature receiver", () => {
        const { generateAtomicDepositAndBridge } = NativeBridgeMethods
        expect(() =>
            generateAtomicDepositAndBridge(
                signer.privateKey,
                signer.publicKey,
                1,
                "usdc",
                "1",
                "base",
                DESTINATION,
                0,
                SEPOLIA,
                CONTRACT,
            ),
        ).toThrow(TypeError)
    })
})

describe("RubicBridge RPC envelopes", () => {
    const trade: BridgeTradePayload = {
        fromToken: "USDC",
        toToken: "USDT",
        amount: HUGE_UINT,
        fromChainId: 137,
        toChainId: 1,
    }
    const mockTrade: RubicTradeWirePayload = {
        trade: null,
        tradeType: "lifi",
        error: { code: "NO_ROUTE" },
    }

    test.each([
        ["getTrade", "get_trade", trade],
        ["executeTrade", "execute_trade", trade],
        ["executeMockTrade", "execute_mock_trade", mockTrade],
    ] as const)(
        "%s posts %s with the payload object and confirm=true",
        async (method, rpcMethod, payload) => {
            const bridge = new RubicBridge()
            const { demos, rpcCall, body } = stubRpc()
            const call = bridge[method] as (
                demos: Demos,
                chain: string,
                payload: BridgeTradePayload | RubicTradeWirePayload,
            ) => Promise<RPCResponse>
            const result = await call(demos, "not-a-chain", payload)

            expect(result).toBe(body)
            expect(rpcCall).toHaveBeenCalledTimes(1)
            expect(rpcCall).toHaveBeenCalledWith(
                {
                    method: "bridge",
                    params: [
                        {
                            method: rpcMethod,
                            chain: "not-a-chain",
                            params: [payload],
                        },
                    ],
                },
                true,
            )
            expect(rpcCall.mock.calls[0][0].params[0].params[0]).toBe(payload)
        },
    )

    test("forwards a numeric amount and an extra payload field unchanged", async () => {
        const payload = {
            fromToken: "NATIVE" as const,
            toToken: "USDC" as const,
            amount: 0,
            fromChainId: 0,
            toChainId: -1,
            memo: "keep-me",
        }
        const { demos, rpcCall } = stubRpc()
        await new RubicBridge().executeTrade(demos, "", payload)
        expect(rpcCall.mock.calls[0][0].params[0]).toEqual({
            method: "execute_trade",
            chain: "",
            params: [payload],
        })
    })

    test.each(["getTrade", "executeTrade", "executeMockTrade"] as const)(
        "%s propagates an RPC rejection",
        async method => {
            const bridge = new RubicBridge()
            const { demos, rpcCall } = stubRpc()
            rpcCall.mockRejectedValueOnce(new Error("socket hang up"))
            const payload = method === "executeMockTrade" ? mockTrade : trade
            const call = bridge[method] as (
                demos: Demos,
                chain: string,
                payload: BridgeTradePayload | RubicTradeWirePayload,
            ) => Promise<RPCResponse>
            await expect(call(demos, "polygon", payload)).rejects.toThrow(
                "socket hang up",
            )
            expect(rpcCall).toHaveBeenCalledTimes(1)
        },
    )
})
