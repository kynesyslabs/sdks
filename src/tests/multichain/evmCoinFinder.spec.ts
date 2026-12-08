import { BaseChain, tokenAddresses } from "@/abstraction/providers/CoinAddresses"
import { EvmCoinFinder } from "../../abstraction/EvmCoinFinder"
import { ethers } from "ethers"
const mockGetCode = jest.fn().mockResolvedValue("0x123")
// Mock the JsonRpcProvider
jest.mock("ethers", () => ({
    ...jest.requireActual("ethers"),
    JsonRpcProvider: jest.fn().mockImplementation(() => ({
        getCode: mockGetCode,
        getNetwork: jest.fn().mockResolvedValue({ chainId: 1 }),
    })),
    isAddress: jest.requireActual("ethers").isAddress,
}))

describe("EVM COIN FINDER TESTS", () => {
    const ETHEREUM_CHAIN_ID = 1
    const BSC_CHAIN_ID = 56
    const ARBITRUM_CHAIN_ID = 42161
    const OPTIMISM_CHAIN_ID = 10
    const USDC_ETH = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"

    test("findNativeEth returns WETH addresses across chains", async () => {
        const result = await EvmCoinFinder.findNativeEth([
            ETHEREUM_CHAIN_ID,
            BSC_CHAIN_ID,
            ARBITRUM_CHAIN_ID,
            OPTIMISM_CHAIN_ID,
        ])
        expect(result[ETHEREUM_CHAIN_ID]).toBeDefined()
        expect(result[BSC_CHAIN_ID]).toBeDefined()
        expect(result[ARBITRUM_CHAIN_ID]).toBeDefined()
        expect(result[OPTIMISM_CHAIN_ID]).toBeDefined()
    })

    test("findWrappedAssets returns native and wrapped assets across chains", async () => {
        const result = await EvmCoinFinder.findWrappedAssets([
            BSC_CHAIN_ID,
            ARBITRUM_CHAIN_ID,
            OPTIMISM_CHAIN_ID,
        ])

        // Check each chain has native address
        expect(result[BSC_CHAIN_ID].native).toBeDefined()
        expect(result[ARBITRUM_CHAIN_ID].native).toBeDefined()
        expect(result[OPTIMISM_CHAIN_ID].native).toBeDefined()

        // Check wrapped addresses if they exist
        if (result[BSC_CHAIN_ID].wrapped !== false) {
            expect(ethers.isAddress(result[BSC_CHAIN_ID].wrapped)).toBe(true)
        }
        if (result[ARBITRUM_CHAIN_ID].wrapped !== false) {
            expect(ethers.isAddress(result[ARBITRUM_CHAIN_ID].wrapped)).toBe(
                true,
            )
        }
        if (result[OPTIMISM_CHAIN_ID].wrapped !== false) {
            expect(ethers.isAddress(result[OPTIMISM_CHAIN_ID].wrapped)).toBe(
                true,
            )
        }
    })

    test("findTokenPairs returns corresponding tokens across chains", async () => {
        const result = await EvmCoinFinder.findTokenPairs(
            USDC_ETH,
            ETHEREUM_CHAIN_ID,
            [BSC_CHAIN_ID, ARBITRUM_CHAIN_ID, OPTIMISM_CHAIN_ID],
        )
        expect(result[BSC_CHAIN_ID]).toBeDefined()
        expect(result[ARBITRUM_CHAIN_ID]).toBeDefined()
        expect(result[OPTIMISM_CHAIN_ID]).toBeDefined()
    })

    test.each(["usdc", "usdt"] as const)(
        "findTokenPairs recognizes both address spellings for %s",
        async token => {
            const registry = tokenAddresses[token]
            const lower = registry.ethereum.mainnet.toLowerCase()
            for (const address of [ethers.getAddress(lower), lower]) {
                const pairs = await EvmCoinFinder.findTokenPairs(
                    address, ETHEREUM_CHAIN_ID, [ETHEREUM_CHAIN_ID, BSC_CHAIN_ID],
                )
                expect(pairs[ETHEREUM_CHAIN_ID]).toEqual({ native: address, wrapped: false })
                expect(pairs[BSC_CHAIN_ID]).toEqual({ native: address, wrapped: registry.bsc.mainnet })
            }
        },
    )

    test("findTokenPairs returns false for an unlisted token", async () => {
        const address = "0x0000000000000000000000000000000000000001"
        const pairs = await EvmCoinFinder.findTokenPairs(address, ETHEREUM_CHAIN_ID, [BSC_CHAIN_ID])
        expect(pairs[BSC_CHAIN_ID]).toEqual({ native: address, wrapped: false })
    })

    test("findTokenPairs rejects invalid addresses", async () => {
        await expect(
            EvmCoinFinder.findTokenPairs("invalid-address", ETHEREUM_CHAIN_ID, [
                BSC_CHAIN_ID,
            ]),
        ).rejects.toThrow("Invalid token address")
    })

    test("findTokenPairs reports the documented code for an address without a contract", async () => {
        mockGetCode.mockResolvedValueOnce("0x")
        const lookup = EvmCoinFinder.findTokenPairs(
            USDC_ETH,
            ETHEREUM_CHAIN_ID,
            [BSC_CHAIN_ID],
        )
        await expect(lookup).rejects.toBeInstanceOf(Error)
        await expect(lookup).rejects.toMatchObject({
            code: "CONTRACT_NOT_FOUND",
            message: "Token contract not found on source chain",
        })
    })

    test("findTokenPairs preserves a provider read error", async () => {
        const readError = new Error("Could not read code")
        mockGetCode.mockRejectedValueOnce(readError)
        await expect(
            EvmCoinFinder.findTokenPairs(USDC_ETH, ETHEREUM_CHAIN_ID, [BSC_CHAIN_ID]),
        ).rejects.toBe(readError)
    })

    test("findTokenPairs treats an empty or zero stablecoin mapping as missing", async () => {
        const zero = "0x0000000000000000000000000000000000000000"
        const usdcOptimism = tokenAddresses.usdc.optimism
        const usdtOptimism = tokenAddresses.usdt.optimism
        const usdcOriginal = usdcOptimism.mainnet
        const usdtOriginal = usdtOptimism.mainnet
        const usdtEth = tokenAddresses.usdt.ethereum.mainnet

        try {
            usdcOptimism.mainnet = ""
            const emptyUsdc = await EvmCoinFinder.findTokenPairs(
                USDC_ETH,
                ETHEREUM_CHAIN_ID,
                [OPTIMISM_CHAIN_ID],
            )
            expect(emptyUsdc[OPTIMISM_CHAIN_ID].wrapped).toBe(false)

            usdcOptimism.mainnet = zero.toUpperCase()
            const zeroUsdc = await EvmCoinFinder.findTokenPairs(
                USDC_ETH,
                ETHEREUM_CHAIN_ID,
                [OPTIMISM_CHAIN_ID],
            )
            expect(zeroUsdc[OPTIMISM_CHAIN_ID].wrapped).toBe(false)

            usdtOptimism.mainnet = zero
            const zeroUsdt = await EvmCoinFinder.findTokenPairs(
                usdtEth,
                ETHEREUM_CHAIN_ID,
                [OPTIMISM_CHAIN_ID],
            )
            expect(zeroUsdt[OPTIMISM_CHAIN_ID].wrapped).toBe(false)
        } finally {
            usdcOptimism.mainnet = usdcOriginal
            usdtOptimism.mainnet = usdtOriginal
        }
    })

    test("getNativeForSupportedChain returns native addresses for all supported chains", () => {
        expect(
            EvmCoinFinder.getNativeForSupportedChain(
                BaseChain.ETHEREUM,
                ETHEREUM_CHAIN_ID,
            ),
        ).toBeDefined()
        expect(
            EvmCoinFinder.getNativeForSupportedChain(
                BaseChain.BSC,
                BSC_CHAIN_ID,
            ),
        ).toBeDefined()
        expect(
            EvmCoinFinder.getNativeForSupportedChain(
                BaseChain.ARBITRUM,
                ARBITRUM_CHAIN_ID,
            ),
        ).toBeDefined()
        expect(
            EvmCoinFinder.getNativeForSupportedChain(
                BaseChain.OPTIMISM,
                OPTIMISM_CHAIN_ID,
            ),
        ).toBeDefined()
    })
})
