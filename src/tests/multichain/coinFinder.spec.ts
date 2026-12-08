import { CoinFinder } from "../../abstraction/CoinFinder"
import {
    BaseChain,
    type SupportedChain,
    tokenAddresses,
} from "../../abstraction/providers/CoinAddresses"

describe("CoinFinder.getNativeForSupportedChain", () => {
    test.each<[SupportedChain, number]>([
        ["bsc_testnet", 97],
        ["ethereum_testnet", 11155111],
        ["arbitrum_testnet", 421614],
        ["optimism_testnet", 11155420],
        ["bsc_mainnet", 56],
    ])("returns the native token for %s with chain ID %i", (chain, id) => {
        expect(CoinFinder.getNativeForSupportedChain(chain, id)).toBe(
            "0x0000000000000000000000000000000000000000",
        )
    })

    test("rejects the BSC mainnet ID for bsc_testnet", () => {
        expect(() => CoinFinder.getNativeForSupportedChain("bsc_testnet", 56))
            .toThrow("Chain ID doesn't match bsc")
    })
})

describe("NON-EVM COIN FINDER TESTS", () => {
    describe("Finding wrapped tokens", () => {
        test("should find wrapped BTC on EVM chains", async () => {
            const wrappedOnEth = await CoinFinder.findWrappedToken(
                BaseChain.BITCOIN,
                BaseChain.ETHEREUM,
            )
            expect(wrappedOnEth).toBe(
                tokenAddresses.bitcoin.wrapped.ethereum.mainnet,
            )

            const wrappedOnBsc = await CoinFinder.findWrappedToken(
                BaseChain.BITCOIN,
                BaseChain.BSC,
            )
            expect(wrappedOnBsc).toBe(
                tokenAddresses.bitcoin.wrapped.bsc.mainnet,
            )
        })

        test("should find wrapped XRP on EVM chains", async () => {
            const wrappedOnEth = await CoinFinder.findWrappedToken(
                BaseChain.XRP,
                BaseChain.ETHEREUM,
            )
            expect(wrappedOnEth).toBe(
                tokenAddresses.xrp.wrapped.ethereum.mainnet,
            )

            const wrappedOnBsc = await CoinFinder.findWrappedToken(
                BaseChain.XRP,
                BaseChain.BSC,
            )
            expect(wrappedOnBsc).toBe(tokenAddresses.xrp.wrapped.bsc.mainnet)
        })

        test.each([BaseChain.BSC, BaseChain.ARBITRUM, BaseChain.OPTIMISM, BaseChain.TON])(
            "returns false when the registry has no source entry for %s",
            async source => {
                await expect(
                    CoinFinder.findWrappedToken(source, BaseChain.ETHEREUM),
                ).resolves.toBe(false)
            },
        )

        test("should return false for unsupported chains", async () => {
            const result = await CoinFinder.findWrappedToken(
                BaseChain.BITCOIN,
                BaseChain.SOLANA,
            )
            expect(result).toBe(false)
        })

        test("returns false for XRP wrapped on Arbitrum and Optimism", async () => {
            await expect(
                CoinFinder.findWrappedToken(BaseChain.XRP, BaseChain.ARBITRUM),
            ).resolves.toBe(false)
            await expect(
                CoinFinder.findWrappedToken(BaseChain.XRP, BaseChain.OPTIMISM),
            ).resolves.toBe(false)
        })

        test("treats an empty or zero wrapped address as missing", async () => {
            const entry = tokenAddresses.xrp.wrapped.ethereum
            const original = entry.mainnet
            const zero = "0x0000000000000000000000000000000000000000"
            try {
                entry.mainnet = ""
                await expect(
                    CoinFinder.findWrappedToken(BaseChain.XRP, BaseChain.ETHEREUM),
                ).resolves.toBe(false)

                entry.mainnet = zero
                await expect(
                    CoinFinder.findWrappedToken(BaseChain.XRP, BaseChain.ETHEREUM),
                ).resolves.toBe(false)

                entry.mainnet = zero.toUpperCase()
                await expect(
                    CoinFinder.findWrappedToken(BaseChain.XRP, BaseChain.ETHEREUM),
                ).resolves.toBe(false)
            } finally {
                entry.mainnet = original
            }
        })

        test("stores unknown wrapped XRP and stablecoin entries as empty strings", () => {
            expect(tokenAddresses.xrp.wrapped.ethereum.testnet).toBe("")
            expect(tokenAddresses.xrp.wrapped.bsc.testnet).toBe("")
            expect(tokenAddresses.xrp.wrapped.arbitrum.mainnet).toBe("")
            expect(tokenAddresses.xrp.wrapped.arbitrum.testnet).toBe("")
            expect(tokenAddresses.xrp.wrapped.optimism.mainnet).toBe("")
            expect(tokenAddresses.xrp.wrapped.optimism.testnet).toBe("")
            expect(tokenAddresses.usdc.optimism.testnet).toBe("")
            expect(tokenAddresses.usdt.arbitrum.testnet).toBe("")
            expect(tokenAddresses.usdt.optimism.testnet).toBe("")
            expect(tokenAddresses.ethereum.mainnet).toBe(
                "0x0000000000000000000000000000000000000000",
            )
        })
    })
})
